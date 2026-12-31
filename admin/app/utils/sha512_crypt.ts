import { createHash, randomBytes } from 'node:crypto'

// SHA-512 based crypt ("$6$"), the password format Ubuntu's autoinstall
// `identity.password` expects. Follows Ulrich Drepper's "Unix crypt using
// SHA-256 and SHA-512" specification, as implemented by glibc.

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const DEFAULT_ROUNDS = 5000

// Byte order of the final digest in the encoded output, three bytes per group.
const GROUPS: Array<[number, number, number]> = [
  [0, 21, 42],
  [22, 43, 1],
  [44, 2, 23],
  [3, 24, 45],
  [25, 46, 4],
  [47, 5, 26],
  [6, 27, 48],
  [28, 49, 7],
  [50, 8, 29],
  [9, 30, 51],
  [31, 52, 10],
  [53, 11, 32],
  [12, 33, 54],
  [34, 55, 13],
  [56, 14, 35],
  [15, 36, 57],
  [37, 58, 16],
  [59, 17, 38],
  [18, 39, 60],
  [40, 61, 19],
  [62, 20, 41],
]

function sha512(...parts: Buffer[]): Buffer {
  const hash = createHash('sha512')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

function repeatTo(source: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let i = 0; i < length; i += source.length) {
    source.copy(out, i, 0, Math.min(source.length, length - i))
  }
  return out
}

function encode24(b2: number, b1: number, b0: number, chars: number): string {
  let w = (b2 << 16) | (b1 << 8) | b0
  let out = ''
  for (let i = 0; i < chars; i++) {
    out += ITOA64[w & 0x3f]
    w >>= 6
  }
  return out
}

export function sha512Crypt(password: string, salt: string, rounds = DEFAULT_ROUNDS): string {
  const p = Buffer.from(password, 'utf8')
  const s = Buffer.from(salt.slice(0, 16), 'utf8')
  const r = Math.min(999_999_999, Math.max(1000, Math.floor(rounds)))

  const b = sha512(p, s, p)

  const aParts: Buffer[] = [p, s, repeatTo(b, p.length)]
  for (let n = p.length; n > 0; n >>= 1) aParts.push(n & 1 ? b : p)
  let c = sha512(...aParts)

  const dp = sha512(...Array.from({ length: p.length }, () => p))
  const pBytes = repeatTo(dp, p.length)

  const ds = sha512(...Array.from({ length: 16 + c[0] }, () => s))
  const sBytes = repeatTo(ds, s.length)

  for (let i = 0; i < r; i++) {
    const parts: Buffer[] = []
    parts.push(i & 1 ? pBytes : c)
    if (i % 3) parts.push(sBytes)
    if (i % 7) parts.push(pBytes)
    parts.push(i & 1 ? c : pBytes)
    c = sha512(...parts)
  }

  let encoded = ''
  for (const [x, y, z] of GROUPS) encoded += encode24(c[x], c[y], c[z], 4)
  encoded += encode24(0, 0, c[63], 2)

  const roundsPart = r === DEFAULT_ROUNDS && rounds === DEFAULT_ROUNDS ? '' : `rounds=${r}$`
  return `$6$${roundsPart}${s.toString('utf8')}$${encoded}`
}

export function randomCryptSalt(length = 16): string {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += ITOA64[bytes[i] & 0x3f]
  return out
}
