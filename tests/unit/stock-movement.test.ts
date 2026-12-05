import { describe, it, expect } from "vitest";
import { stockMovement } from "../../src/lib/pricing";

describe("stock movement on status change", () => {
  it("restocks when an order is canceled", () => {
    expect(stockMovement("NEW", "CANCELED")).toBe(1);
    expect(stockMovement("READY", "CANCELED")).toBe(1);
  });

  it("takes stock again when a canceled order is re-opened", () => {
    expect(stockMovement("CANCELED", "NEW")).toBe(-1);
  });

  it("leaves stock alone otherwise", () => {
    expect(stockMovement("NEW", "TYING")).toBe(0);
    expect(stockMovement("CANCELED", "CANCELED")).toBe(0);
  });
});
