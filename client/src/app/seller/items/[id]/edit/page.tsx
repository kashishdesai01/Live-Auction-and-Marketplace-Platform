"use client";
import { use, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import api from "@/lib/api";
import type { Item } from "@/lib/types";
function EditForm({ item }: { item: Item }) {
  const qc = useQueryClient();
  const router = useRouter();
  const [title, setTitle] = useState(item.title),
    [description, setDescription] = useState(item.description || ""),
    [price, setPrice] = useState(String(item.starting_price)),
    [error, setError] = useState(""),
    [saving, setSaving] = useState(false);
  if (item.status !== "draft")
    return <p>This item is already scheduled and cannot be edited.</p>;
  return (
    <form
      className="space-y-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        setError("");
        try {
          await api.patch(`/seller/items/${item.id}`, {
            title,
            description,
            starting_price: price,
          });
          await qc.invalidateQueries({ queryKey: ["seller-items"] });
          router.push("/seller/items");
        } catch {
          setError(
            "Unable to save. Check the title and price, then try again.",
          );
        } finally {
          setSaving(false);
        }
      }}
    >
      <label className="block">
        Item title
        <input
          className="block w-full p-3 bg-white/5 border rounded-lg"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
          minLength={3}
        />
      </label>
      <label className="block">
        Description
        <textarea
          className="block w-full p-3 bg-white/5 border rounded-lg"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <label className="block">
        Starting price
        <input
          className="block w-full p-3 bg-white/5 border rounded-lg"
          type="number"
          min="0.01"
          step="0.01"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          required
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button className="p-3 bg-primary rounded-lg" disabled={saving}>
        Save listing
      </button>
    </form>
  );
}
export default function EditItem({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const { data, isLoading, isError } = useQuery<Item>({
    queryKey: ["seller-item", id],
    queryFn: async () => (await api.get(`/seller/items/${id}`)).data.item,
  });
  return (
    <div className="max-w-2xl mx-auto p-8">
      <h1 className="text-2xl mb-6">Edit listing</h1>
      {isLoading ? (
        <p>Loading…</p>
      ) : isError || !data ? (
        <p role="alert">Item unavailable.</p>
      ) : (
        <EditForm item={data} />
      )}
    </div>
  );
}
