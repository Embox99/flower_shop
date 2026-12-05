import { z } from "zod";
import { prisma } from "../../../../../../../lib/prisma";
import { json, route, bad, readBody } from "../../../../../../../lib/api";
import { requireStaff } from "../../../../../../../lib/auth-helpers";
import { invalidateCatalog } from "../../../../../../../lib/catalog";

type Params = { params: Promise<{ id: string; variantId: string }> };

const patchSchema = z.object({
  label:      z.string().min(1).optional(),
  stems:      z.number().int().min(0).nullable().optional(),
  priceDelta: z.number().int().optional(),
  stockQty:   z.number().int().min(0).optional(),
});

/** PATCH /api/admin/products/[id]/variants/[variantId] — restock / reprice a variant. */
export const PATCH = route(async (req: Request, { params }: Params) => {
  await requireStaff();
  const { id, variantId } = await params;
  const data = await readBody(req, patchSchema);

  const variant = await prisma.productVariant.findFirst({
    where: { id: variantId, productId: id },
    include: { product: { select: { basePrice: true } } },
  });
  if (!variant) return bad("Variant not found", 404);

  // A negative delta makes a cheaper size, but the final price can't go below zero.
  if (data.priceDelta !== undefined && variant.product.basePrice + data.priceDelta < 0) {
    return bad("Price adjustment would make this variant cost less than $0", 422);
  }

  const updated = await prisma.productVariant.update({
    where: { id: variant.id },
    data,
  });
  invalidateCatalog();
  return json({ variant: updated });
});
