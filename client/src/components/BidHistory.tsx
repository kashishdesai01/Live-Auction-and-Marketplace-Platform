"use client";
import { useAuctionStore } from "@/stores/auctionStore";
import type { Bid } from "@/lib/types";
export function BidHistory({
  auctionId,
  initialBids,
}: {
  auctionId: string;
  initialBids: Bid[];
}) {
  const state = useAuctionStore();
  const bids =
    state.auctionId === auctionId && state.version > 0
      ? state.bids
      : initialBids.map((b) => ({ ...b, timestamp: b.placed_at }));
  if (!bids.length) return null;
  return (
    <section
      className="mt-4 glass-card rounded-2xl border border-white/10 overflow-hidden"
      aria-label="Bid history"
    >
      <h3 className="p-4 font-semibold">
        Bid History{" "}
        <span className="text-muted-foreground text-xs">
          {bids.length} recent bids
        </span>
      </h3>
      <div className="max-h-72 overflow-y-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className="p-3 text-left">Bidder</th>
              <th className="p-3 text-right">Amount</th>
              <th className="p-3 text-right">Time (UTC)</th>
            </tr>
          </thead>
          <tbody>
            {bids.map((bid, index) => (
              <tr
                key={bid.timestamp + index}
                className="border-t border-white/5"
              >
                <td className="p-3">{bid.bidder_name}</td>
                <td className="p-3 text-right text-primary">
                  ${Number(bid.amount).toFixed(2)}
                </td>
                <td className="p-3 text-right">
                  {new Date(bid.timestamp).toISOString().slice(11, 19)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
