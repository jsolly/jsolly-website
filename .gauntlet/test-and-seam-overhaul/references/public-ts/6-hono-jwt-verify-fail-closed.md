# Theme 6: Typed fail-closed validator at an external boundary (Hono JWT `isTokenHeader` / `verify`)

Source: <https://github.com/honojs/hono/blob/f6e5ce1473781ffa1fa245c78c4767a78988515c/src/utils/jwt/jwt.ts> (`honojs/hono` at commit `f6e5ce1473781ffa1fa245c78c4767a78988515c`, lines L38-L65, L109-L170).

Craft: Untrusted input enters as `unknown`, is narrowed by a user-defined type guard that rejects unknown `alg`, wrong `typ` and any `crit`, and every claim check (`nbf`, `exp`, `iat`, `iss`, `aud`, canonical signature encoding) throws a distinct typed error instead of returning a soft default.

Lead-only caveat (strip before blind judging): `verify` reads `Date.now()` directly; our bar injects the clock. The guard keeps two narrowing casts on an already-`object` value.

Lines 38-65:

```ts
export interface TokenHeader {
  alg: SignatureAlgorithm
  typ?: string
  kid?: string
}

// `typ` is a media type, so it is case-insensitive and `application/` may be omitted (RFC 7515 4.1.9)
const normalizeTyp = (typ: string): string => typ.toLowerCase().replace(/^application\//, '')

const isTyp = (value: unknown, expected: string | string[]): boolean =>
  typeof value === 'string' &&
  [expected].flat().some((typ) => normalizeTyp(typ) === normalizeTyp(value))

export function isTokenHeader(obj: unknown, typ?: string | string[]): obj is TokenHeader {
  if (typeof obj === 'object' && obj !== null) {
    const objWithAlg = obj as { [key: string]: unknown }
    return (
      'alg' in objWithAlg &&
      Object.values(AlgorithmTypes).includes(objWithAlg.alg as AlgorithmTypes) &&
      (typ === undefined
        ? !('typ' in objWithAlg) || isTyp(objWithAlg.typ, 'JWT')
        : isTyp(objWithAlg.typ, typ)) &&
      // no extension is implemented, so any `crit` must be rejected (RFC 7515 4.1.11)
      !('crit' in objWithAlg)
    )
  }
  return false
}
```

Lines 109-170:

```ts
export const verify = async (
  token: string,
  publicKey: SignatureKey,
  algOrOptions: SignatureAlgorithm | VerifyOptionsWithAlg
): Promise<JWTPayload> => {
  if (!algOrOptions) {
    throw new JwtAlgorithmRequired()
  }

  const {
    alg,
    iss,
    nbf = true,
    exp = true,
    iat = true,
    aud,
    typ,
  } = typeof algOrOptions === 'string' ? { alg: algOrOptions } : algOrOptions

  if (!alg) {
    throw new JwtAlgorithmRequired()
  }

  const tokenParts = token.split('.')
  if (tokenParts.length !== 3) {
    throw new JwtTokenInvalid(token)
  }

  const { header, payload } = decode(token)
  if (!isTokenHeader(header, typ)) {
    throw new JwtHeaderInvalid(header)
  }
  if (header.alg !== alg) {
    throw new JwtAlgorithmMismatch(alg, header.alg)
  }
  const now = Math.floor(Date.now() / 1000)
  if (nbf && payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > now) {
      throw new JwtTokenNotBefore(token)
    }
  }
  if (exp && payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= now) {
      throw new JwtTokenExpired(token)
    }
  }
  if (iat && payload.iat !== undefined) {
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || now < payload.iat) {
      throw new JwtTokenIssuedAt(now, payload.iat)
    }
  }
  if (iss) {
    if (!payload.iss) {
      throw new JwtTokenIssuer(iss, null)
    }
    if (typeof iss === 'string' && payload.iss !== iss) {
      throw new JwtTokenIssuer(iss, payload.iss)
    }
    if (iss instanceof RegExp && !iss.test(payload.iss)) {
      throw new JwtTokenIssuer(iss, payload.iss)
    }
  }
```
