/**
 * File cards and agent context lines share a UTF-16 size limit convention.
 * Keep the last character whole when trimming either preview.
 * @since 1.0.0
 */

/**
 * Cut at a positive UTF-16 budget without splitting a surrogate pair.
 * @since 1.0.0
 * @category utilities
 */
export const textPrefix = (text: string, limit: number): string => {
  if (text.length <= limit) return text
  return text.slice(0, text.codePointAt(limit - 1)! > 0xffff ? limit - 1 : limit)
}
