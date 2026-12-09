/**
 * Lee el número que la persona escribió aunque traiga palabras o separadores:
 * "12 metros" → 12, "C$5,640" → 5640, "1,5" → 1.5, "2.5 latas" → 2.5. NaN si no hay número.
 * La coma es de miles solo si viene en grupos de 3 ("83,100"); si no, es decimal.
 */
export function readTypedNumber(raw: string): number {
  const match = raw.replace(/\s/g, "").match(/\d[\d.,]*/);
  if (!match) return NaN;
  const text = match[0].replace(/[.,]$/, "");
  const normalized = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text) ? text.replace(/,/g, "") : text.replace(",", ".");
  return Number(normalized);
}
