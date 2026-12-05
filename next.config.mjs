// next.config.mjs
const isDev = process.env.NODE_ENV !== "production";

// Origins the browser talks to directly: the S3/MinIO endpoint for presigned
// image uploads and wherever uploaded images are served from.
const storageOrigins = [
  ...new Set(
    [process.env.S3_ENDPOINT, process.env.S3_PUBLIC_URL]
      .filter(Boolean)
      .map((u) => new URL(u).origin),
  ),
].join(" ");

// Next injects inline bootstrap scripts, so script-src needs 'unsafe-inline'
// without a nonce setup; dev tooling also needs eval.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: https: ${storageOrigins}`,
  "font-src 'self' data:",
  `connect-src 'self' https://*.amazonaws.com https://*.r2.cloudflarestorage.com ${storageOrigins}${isDev ? " ws:" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  ...(isDev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]),
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  images: {
    remotePatterns: [
      // S3 / MinIO (local dev)
      { protocol: "http",  hostname: "localhost", port: "9000" },
      // Cloudflare R2
      { protocol: "https", hostname: "*.r2.cloudflarestorage.com" },
      // AWS S3
      { protocol: "https", hostname: "*.s3.amazonaws.com" },
      { protocol: "https", hostname: "s3.amazonaws.com" },
      // Public CDN for previews / placeholders
      { protocol: "https", hostname: "images.pexels.com" },
    ],
  },
  experimental: {
    // Surface server-action stack traces in dev.
    typedRoutes: false,
  },
};

export default nextConfig;
