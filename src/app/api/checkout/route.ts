import { z } from "zod";
import { prisma } from "../../../lib/prisma";
import { auth } from "../../../lib/auth";
import { json, route, bad, readBody, HttpError } from "../../../lib/api";
import { getOrCreateCart, priceCart } from "../../../lib/cart";
import { enforceRateLimit } from "../../../lib/rate-limit";
import { cookies } from "next/headers";
import { rememberOrder } from "../../../lib/orders";
import { invalidateCatalog } from "../../../lib/catalog";
import { DELIVERY_OPTIONS, lineProblem } from "../../../lib/pricing";

const DAY_MS = 24 * 60 * 60 * 1000;
/** "Pick a date" offers up to 30 days out. */
const MAX_DAYS_AHEAD = 30;

/** Delivery date must be today (allowing for time zones) up to 30 days out. */
function isBookableDate(iso: string) {
  const t = new Date(iso).getTime();
  const now = Date.now();
  return t >= now - DAY_MS && t <= now + (MAX_DAYS_AHEAD + 1) * DAY_MS;
}

const text = (max: number) => z.string().trim().max(max);

const schema = z.object({
  recipientName: text(120).min(1, "Required"),
  recipientPhone: text(32).min(4),
  addressLine1: text(200).min(1, "Required"),
  addressLine2: text(200).optional(),
  city: text(100).min(1),
  zip: text(20).optional(),
  country: z.string().trim().length(2).default("IL"),

  // The fee is derived from this on the server; the client never sends a price.
  delivery: z.enum(DELIVERY_OPTIONS).default("today"),
  deliveryWindow: text(80).min(1),
  deliveryDate: z.string().datetime()
    .refine(isBookableDate, `Pick a delivery date within the next ${MAX_DAYS_AHEAD} days`)
    .optional(),

  giftMessage: text(160).optional(),

  // Optional — capture an email for guest checkout. If signed in we use the
  // session email instead.
  email: z.string().trim().email().max(254).optional(),
  name:  text(120).optional(),
});

/** Order code generator: FS-XXXXX, retry on collision. */
async function uniqueCode(): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = "FS-" + Math.floor(20000 + Math.random() * 80000);
    const hit = await prisma.order.findUnique({ where: { code } });
    if (!hit) return code;
  }
  // Fall back to timestamp-ish suffix.
  return "FS-" + Date.now().toString().slice(-6);
}

/**
 * POST /api/checkout
 *
 * Converts the current cart into an Order, clears the cart cookie, and returns
 * the order code so the storefront can redirect to /success/[code].
 *
 * Payment is mocked: the order goes in as PENDING and the admin marks it PAID.
 */
export const POST = route(async (req: Request) => {
  // Throttle checkout to curb order flooding / card-testing-style abuse.
  await enforceRateLimit(req, "checkout", { limit: 10, windowSec: 60 });

  const data = await readBody(req, schema);
  const cart = await getOrCreateCart();
  const priced = await priceCart(cart.id, data.delivery);
  if (priced.lines.length === 0) return bad("Cart is empty", 400);

  // Products can be archived or sell out after they were added to the cart.
  const items = await prisma.cartItem.findMany({
    where: { cartId: cart.id },
    include: { product: true, variant: true },
  });
  for (const it of items) {
    const problem = lineProblem(it.product, it.variant, it.qty);
    if (problem) return bad(`"${it.product.name}" is ${problem}`, 409);
  }

  const session = await auth();
  let userId = session?.user?.id || null;

  // Guest checkout: if no session but they gave an email, create a (or reuse) customer record.
  if (!userId && data.email) {
    const existing = await prisma.user.findUnique({ where: { email: data.email.toLowerCase() } });
    const u = existing ?? (await prisma.user.create({
      data: { email: data.email.toLowerCase(), name: data.name || null },
    }));
    userId = u.id;
  }

  const code = await uniqueCode();

  // Everything below is atomic: stock is decremented, the order is created, and
  // the cart is emptied as one unit. If stock runs out mid-flight the whole
  // transaction rolls back and nothing is persisted.
  const order = await prisma.$transaction(async (tx) => {
    // ── Decrement stock with an atomic guard ──────────────────────────────
    // Stock lives on ProductVariant, so every line must carry a variant. The
    // `stockQty: { gte: qty }` filter makes the check-and-decrement a single
    // race-free statement: if another concurrent checkout already took the
    // last units, updateMany affects 0 rows and we abort.
    for (const l of priced.lines) {
      const res = !l.variantId ? { count: 0 } : await tx.productVariant.updateMany({
        where: { id: l.variantId, productId: l.productId, stockQty: { gte: l.qty } },
        data: { stockQty: { decrement: l.qty } },
      });
      if (res.count === 0) {
        throw new HttpError(`"${l.productName}" is out of stock`, 409);
      }
    }

    // Keep the per-product sales tally current so "bestseller" sorting works.
    for (const l of priced.lines) {
      if (!l.productId) continue;
      await tx.product.update({
        where: { id: l.productId },
        data: { totalSold: { increment: l.qty } },
      });
    }

    const created = await tx.order.create({
      data: {
        code,
        userId,
        subtotal: priced.subtotal,
        deliveryFee: priced.deliveryFee,
        total: priced.total,
        currency: priced.currency,
        recipientName: data.recipientName,
        recipientPhone: data.recipientPhone,
        addressLine1: data.addressLine1,
        addressLine2: data.addressLine2,
        city: data.city,
        zip: data.zip,
        country: data.country,
        deliveryWindow: data.deliveryWindow,
        deliveryDate: data.deliveryDate ? new Date(data.deliveryDate) : null,
        giftMessage: data.giftMessage,
        items: {
          create: priced.lines.map((l) => ({
            productId: l.productId!,
            variantId: l.variantId || null,
            productName: l.productName,
            variantLabel: l.variantLabel,
            unitPrice: l.unitPrice,
            qty: l.qty,
            total: l.total,
          })),
        },
        events: {
          create: [{ kind: "PLACED", message: "Order placed via storefront." }],
        },
      },
      include: { items: true },
    });

    // Clear the cart items inside the transaction so a successful order always
    // leaves an empty cart (and a failed one leaves the cart intact for retry).
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });

    return created;
  });

  // Stock and bestseller tallies changed — refresh the cached catalogue.
  invalidateCatalog();

  // Cookie mutation must happen outside the DB transaction.
  await rememberOrder(order.code);
  if (!session) {
    const store = await cookies();
    store.delete("fs_cart");
    // Anon cart record stays (debugging / re-attribution); not user-visible.
  }

  return json({ code: order.code, id: order.id, total: order.total });
});
