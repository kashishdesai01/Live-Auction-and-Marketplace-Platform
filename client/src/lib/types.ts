export interface Category {
  id: number;
  name: string;
  slug: string;
  icon_url?: string;
  children?: Category[];
}
export interface Auction {
  id: string;
  auction_id?: string;
  item_title: string;
  title: string;
  description?: string;
  item_image?: string;
  image_urls?: string[];
  current_price: number;
  starting_price: number;
  end_time: string;
  start_time: string;
  status: string;
  auction_status?: string;
  bid_count?: number;
  viewer_count?: number;
  category_name?: string;
  category?: { name: string };
  seller_name?: string;
  is_verified_seller?: boolean;
  condition?: string;
  created_at: string;
}
export interface Item extends Auction {
  title: string;
  category_id: number;
  reserve_price?: number;
}
export interface Bid {
  id: string;
  bidder_id: string;
  bidder_name: string;
  amount: number;
  placed_at: string;
  status: string;
}
export interface MarketplaceNotification {
  id: string;
  type: string;
  is_read: boolean;
  created_at: string;
  message?: string;
  title?: string;
  payload: Record<string, string | number>;
}
export interface Seller {
  id: string;
  display_name: string;
  storefront_name: string;
  avg_rating: number;
  total_sales: number;
  is_verified_seller: boolean;
}
export interface Order {
  id: string;
  item_title: string;
  item_image?: string;
  buyer_name: string;
  amount: number;
  created_at: string;
  status?: string;
  payment_status: string;
  shipping_status: string;
  tracking_number?: string;
  shipping_address?: { street?: string; line1?: string; city?: string };
}
export interface ApiFailure {
  response?: {
    data?: {
      message?: string;
      error?: { message?: string; reason?: string; code?: string };
    };
  };
}
