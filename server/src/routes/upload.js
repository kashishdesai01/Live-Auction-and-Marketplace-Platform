const router = require("express").Router();
const { authenticate, requireRole } = require("../middleware/auth");
const multer = require("multer");
const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const { AppError } = require("../middleware/error");
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
});
function format(bytes) {
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString()))
    return "gif";
  if (
    bytes.subarray(0, 4).toString() === "RIFF" &&
    bytes.subarray(8, 12).toString() === "WEBP"
  )
    return "webp";
  return null;
}
async function saveImages(req, res, next) {
  try {
    if (!req.files?.length)
      throw new AppError("Choose an image", 400, "INVALID_IMAGE");
    const images = req.files.map((file) => {
      const ext = format(file.buffer);
      if (!ext)
        throw new AppError("Unsupported image content", 400, "INVALID_IMAGE");
      return { ...file, ext };
    });
    const provider = process.env.UPLOAD_PROVIDER || "local";
    const urls = [];
    for (const image of images) {
      if (provider === "cloudinary") {
        const cloud = require("cloudinary").v2;
        cloud.config({
          cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
          api_key: process.env.CLOUDINARY_API_KEY,
          api_secret: process.env.CLOUDINARY_API_SECRET,
        });
        const result = await new Promise((resolve, reject) => {
          const stream = cloud.uploader.upload_stream(
            { folder: `auction-items/${req.user.sub}`, resource_type: "image" },
            (e, r) => (e ? reject(e) : resolve(r)),
          );
          stream.end(image.buffer);
        });
        urls.push(result.secure_url);
      } else if (provider === "local") {
        const dir = path.resolve(process.env.UPLOAD_DIR || "uploads");
        await fs.mkdir(dir, { recursive: true });
        const name = `${randomUUID()}.${image.ext}`;
        await fs.writeFile(path.join(dir, name), image.buffer);
        urls.push(
          `${process.env.API_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`}/uploads/${name}`,
        );
      } else
        throw new AppError(
          "Upload provider not configured",
          503,
          "UPLOAD_UNAVAILABLE",
        );
    }
    res.json({ urls });
  } catch (e) {
    next(e);
  }
}
router.post(
  ["/images", "/local"],
  authenticate,
  requireRole("seller"),
  upload.array("images", 10),
  saveImages,
);
module.exports = router;
