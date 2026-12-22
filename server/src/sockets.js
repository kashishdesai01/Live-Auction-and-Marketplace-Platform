const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
let io;
function publishViewers(id) {
  if (!io) return;
  const count = io.sockets.adapter.rooms.get(`auction_${id}`)?.size || 0;
  io.to(`auction_${id}`).emit("viewer_update", { count });
}
function initSocket(server) {
  io = new Server(server, {
    cors: {
      origin: process.env.CORS_ORIGIN || "http://localhost:3000",
      credentials: true,
    },
  });
  io.on("connection", (socket) => {
    try {
      const user = jwt.verify(
        socket.handshake.auth?.token,
        process.env.JWT_SECRET,
      );
      socket.join(`user:${user.sub}`);
    } catch {}
    const joined = new Set();
    socket.on("join_auction", async (id) => {
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return;
      joined.add(id);
      await socket.join(`auction_${id}`);
      publishViewers(id);
    });
    socket.on("leave_auction", async (id) => {
      if (!joined.delete(id)) return;
      await socket.leave(`auction_${id}`);
      publishViewers(id);
    });
    socket.on("disconnect", () => {
      for (const id of joined) publishViewers(id);
      joined.clear();
    });
  });
  return io;
}
function getIO() {
  if (!io) throw new Error("Socket.IO is not initialized");
  return io;
}
module.exports = {
  initSocket,
  getIO,
  stopAuctionTick: () => {},
  viewerCount: (id) =>
    io?.sockets.adapter.rooms.get(`auction_${id}`)?.size || 0,
};
