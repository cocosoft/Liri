/** 将任意评分安全格式化为固定 5 颗星（★实心/☆空心）。 */
export function formatRatingStars(rating: unknown): string {
  const value = typeof rating === "number" ? rating : Number(rating);
  const stars = Number.isFinite(value)
    ? Math.min(5, Math.max(0, Math.round(value)))
    : 0;
  return "★".repeat(stars) + "☆".repeat(5 - stars);
}
