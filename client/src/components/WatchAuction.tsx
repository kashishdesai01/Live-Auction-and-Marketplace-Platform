"use client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import api from "@/lib/api";
export function WatchAuction({ auctionId }: { auctionId: string }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const key = ["watch-status", auctionId, user?.id];
  const { data, isLoading } = useQuery({
    queryKey: key,
    enabled: !!user?.roles.includes("buyer"),
    queryFn: async () =>
      (await api.get(`/auctions/${auctionId}`)).data.is_watching as boolean,
  });
  const toggle = useMutation({
    mutationFn: () =>
      data
        ? api.delete(`/buyer/watchlist/${auctionId}`)
        : api.post(`/buyer/watchlist/${auctionId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ["buyer-watchlist"] });
    },
  });
  if (!user?.roles.includes("buyer")) return null;
  return (
    <div className="my-4">
      <button
        disabled={isLoading || toggle.isPending}
        onClick={() => toggle.mutate()}
        aria-pressed={!!data}
        className="px-4 py-2 border rounded-lg"
      >
        {data ? "Remove from watchlist" : "Watch auction"}
      </button>
      {toggle.isError && (
        <p role="alert">Unable to update watchlist. Try again.</p>
      )}
    </div>
  );
}
