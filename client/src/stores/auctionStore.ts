import type { ApiFailure } from "@/lib/types";
import { create } from "zustand";
import { io, Socket } from "socket.io-client";
import api, { getAccessToken } from "@/lib/api";

interface Bid {
  bidder_name: string;
  amount: number;
  timestamp: string;
}

interface AuctionState {
  socket: Socket | null;
  auctionId: string | null;
  currentPrice: number;
  version: number;
  auctionStatus: string;
  timeRemaining: number;
  bids: Bid[];
  viewerCount: number;
  isConnected: boolean;
  lastRejectReason: string | null;
  isAuctionEnded: boolean;
  winner: { winner_id: string; final_price: number; item_title: string } | null;

  connect: (auctionId: string, initialPrice: number, endTime: string) => void;
  disconnect: () => void;
  placeBid: (amount: number) => Promise<boolean>;
  clearRejectReason: () => void;
  setRejectReason: (reason: string | null) => void;
}

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || "http://localhost:5000";

export const useAuctionStore = create<AuctionState>((set, get) => ({
  socket: null,
  auctionId: null,
  currentPrice: 0,
  version: 0,
  auctionStatus: "",
  timeRemaining: 0,
  bids: [],
  viewerCount: 0,
  isConnected: false,
  lastRejectReason: null,
  isAuctionEnded: false,
  winner: null,

  connect: (auctionId, initialPrice, endTime) => {
    const existing = get().socket;
    if (existing) existing.disconnect();

    set({
      currentPrice: Number(initialPrice),
      version: 0,
      auctionStatus: "",
      viewerCount: 0,
      timeRemaining: new Date(endTime).getTime() - Date.now(),
      bids: [],
      isAuctionEnded: false,
      winner: null,
    });

    const socket = io(WS_URL, {
      auth: { token: getAccessToken() },
      transports: ["websocket", "polling"], // Fallback to polling allowed
    });

    const reconcile = () => {
      api
        .get(`/auctions/${auctionId}`)
        .then(({ data }) => {
          if (get().auctionId !== auctionId) return;
          if (Number(data.auction.version) < get().version) return;
          set({
            currentPrice: Number(data.auction.current_price),
            version: data.auction.version,
            auctionStatus: data.auction.status,
            isAuctionEnded: data.auction.status === "ended",
            winner: data.auction.winner_id
              ? {
                  winner_id: data.auction.winner_id,
                  final_price: Number(data.auction.final_price),
                  item_title: data.auction.item_title,
                }
              : null,
            bids: data.bids.map(
              (b: {
                bidder_name: string;
                amount: number;
                placed_at: string;
              }) => ({ ...b, timestamp: b.placed_at }),
            ),
          });
        })
        .catch(() =>
          set({
            lastRejectReason:
              "Unable to refresh auction. Reconnect to try again.",
          }),
        );
    };
    socket.on("connect", () => {
      set({ isConnected: true });
      socket.emit("join_auction", auctionId);
      reconcile();
    });

    socket.on("disconnect", () => set({ isConnected: false }));

    // Listen to our backend broadcast when anyone places a successful bid
    socket.on("viewer_update", ({ count }) => set({ viewerCount: count }));
    socket.on("bid_placed", ({ newPrice, bid, version }) => {
      if (version <= get().version) return;
      set((state) => ({
        currentPrice: Number(newPrice),
        version,
        bids: [
          {
            bidder_name: bid.bidder_name,
            amount: bid.amount,
            timestamp: bid.placed_at,
          },
          ...state.bids,
        ].slice(0, 50),
      }));
    });

    socket.on("auction_ended", (data) => {
      set({
        isAuctionEnded: true,
        auctionStatus: "ended",
        winner: data.winner_id ? data : null,
      });
    });

    const snapshotTimer = setInterval(reconcile, 5000);
    const timer = setInterval(() => {
      if (get().auctionId === auctionId)
        set({
          timeRemaining: Math.max(0, new Date(endTime).getTime() - Date.now()),
        });
    }, 1000);
    socket.on("disconnect", () => {
      if (!socket.active) {
        clearInterval(timer);
        clearInterval(snapshotTimer);
      }
    });
    set({ socket, auctionId });
  },

  disconnect: () => {
    const { socket, auctionId } = get();
    if (socket && auctionId) {
      socket.emit("leave_auction", auctionId);
      socket.disconnect();
    }
    set({ socket: null, auctionId: null, isConnected: false });
  },

  placeBid: async (amount) => {
    const { auctionId } = get();
    if (!auctionId) return false;

    const previousVersion = get().version;
    set({ lastRejectReason: null });

    try {
      const { data } = await api.post(`/auctions/${auctionId}/bid`, {
        amount,
        idempotency_key: crypto.randomUUID(),
      });
      const confirmedPrice =
        data?.new_price !== undefined ? Number(data.new_price) : amount;
      if (get().version === previousVersion)
        set({ currentPrice: confirmedPrice });
      set({ lastRejectReason: null });
      return true;
    } catch (caught: unknown) {
      const err = caught as ApiFailure;
      const reason =
        err?.response?.data?.error?.reason ||
        err?.response?.data?.error?.message ||
        err?.response?.data?.error?.code ||
        "Network error placing bid";
      // Revert optimistic price on reject/failure.
      set({ lastRejectReason: String(reason) });
      return false;
    }
  },

  clearRejectReason: () => set({ lastRejectReason: null }),
  setRejectReason: (reason) => set({ lastRejectReason: reason }),
}));
