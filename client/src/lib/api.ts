import axios from "axios";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000/api";

export const api = axios.create({
  baseURL: API_URL,
  withCredentials: true, // send cookies (refresh token)
});

let accessToken: string | null = null;

export function setAccessToken(token: string | null) {
  accessToken = token;
}

export function getAccessToken() {
  return accessToken;
}

// Attach access token to every request
api.interceptors.request.use((config) => {
  if (accessToken) {
    config.headers.Authorization = `Bearer ${accessToken}`;
  }
  return config;
});

let refreshPromise: Promise<string> | null = null;

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const request = error.config;
    if (
      !request ||
      error.response?.status !== 401 ||
      request._retry ||
      request.url?.startsWith("/auth/")
    )
      throw error;
    request._retry = true;
    if (!refreshPromise) {
      refreshPromise = axios
        .post(`${API_URL}/auth/refresh`, {}, { withCredentials: true })
        .then(({ data }) => {
          setAccessToken(data.access_token);
          return data.access_token as string;
        })
        .catch((err) => {
          setAccessToken(null);
          throw err;
        })
        .finally(() => {
          refreshPromise = null;
        });
    }
    const token = await refreshPromise;
    request.headers.Authorization = `Bearer ${token}`;
    return api(request);
  },
);

export default api;
