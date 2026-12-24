export type CancelResult = { charged: true; amount: number } | { charged: false };

/** What a payment or model provider must offer for recovery to be safe. */
export interface Provider {
  charge(key: string, recipient: string, maxAmount: number): Promise<number>;
  cancel(key: string): Promise<CancelResult>;
}

export type Fault = "none" | "fail_before" | "lose_reply" | "arrive_late";

export class FakeProvider implements Provider {
  charges = new Map<string, number>();
  cancelled = new Set<string>();
  late: Array<() => void> = []; // requests still "on the network"
  down = false;
  fault: () => Fault = () => "none";
  price: (max: number) => number = (max) => max;

  async charge(key: string, _recipient: string, max: number): Promise<number> {
    const fault = this.down ? "fail_before" : this.fault();
    if (fault === "fail_before") throw new Error("network error");
    const apply = () => {
      if (!this.cancelled.has(key) && !this.charges.has(key)) this.charges.set(key, this.price(max));
    };
    if (fault === "arrive_late") { this.late.push(apply); throw new Error("timeout"); }
    apply();
    if (fault === "lose_reply") throw new Error("timeout");
    const amount = this.charges.get(key);
    if (amount === undefined) throw new Error("cancelled");
    return amount;
  }

  async cancel(key: string): Promise<CancelResult> {
    if (this.down) throw new Error("network error");
    const amount = this.charges.get(key);
    if (amount !== undefined) return { charged: true, amount };
    this.cancelled.add(key);
    return { charged: false };
  }
}
