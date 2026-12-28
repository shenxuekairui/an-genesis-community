// The wire values are JSON decimals. Sum those decimals before rounding
// inward, so a floating-point carry cannot reveal one extra border pixel.
function fraction(value: number) {
  const [mantissa, exponent] = String(value).split('e')
  const [integer, decimal = ''] = mantissa!.split('.')
  return { numerator: BigInt(integer! + decimal), divisor: 10n ** BigInt(decimal.length - Number(exponent ?? 0)) }
}

export function pixelRange(origin: number, length: number, extent: number) {
  if (!(origin >= 0 && origin < 1 && length > 0 && length <= 1) ||
      !Number.isSafeInteger(extent) || extent < 1) return null
  const start = fraction(origin), span = fraction(length)
  const denominator = start.divisor * span.divisor
  const sum = start.numerator * span.divisor + span.numerator * start.divisor
  if (sum > denominator) return null
  const size = BigInt(extent)
  return {
    first: Number((start.numerator * size + start.divisor - 1n) / start.divisor),
    end: Number((sum * size) / denominator),
  }
}
