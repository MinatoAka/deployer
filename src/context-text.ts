// Helper teks pesan hook — salinan kanonis yang sama di memory, reviewer,
// deployer, builder, dan writer. File ini identik byte-for-byte di kelima
// repo dan di-hash oleh test "integrasi context-text" di tiap repo:
// mengubahnya di satu repo tanpa menyelaraskan empat repo lain membuat
// test gagal. Ubah selalu lewat kelima repo sekaligus, lalu perbarui
// hash di test kelima repo.

function collectText(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map((v) => collectText(v, depth + 1)).filter(Boolean).join("\n")
  if (typeof value === "object") {
    const o = value as Record<string, unknown>
    if (typeof o.text === "string" && (o.type === "text" || o.type === "input_text" || o.type === undefined)) {
      return o.text
    }
    return [o.content, o.parts, o.text].map((v) => collectText(v, depth + 1)).filter(Boolean).join("\n")
  }
  return ""
}

/** Ekstrak teks pesan user terakhir dari berbagai bentuk pesan hook. */
export function extractLatestUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined
    if (!msg || msg.role !== "user") continue
    const text = collectText(msg.content ?? msg.parts ?? msg.text)
    if (text.trim()) return text
  }
  return ""
}
