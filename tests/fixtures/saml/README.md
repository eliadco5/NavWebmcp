# SAML test fixtures

`idp-key.pem` and `idp-cert.pem` are a throwaway, self-signed key pair (CN
`navwebmcp-test-idp`) that `tests/idp-helpers.ts` uses to sign SAML assertions in
unit tests. They protect nothing and must never be configured on a real deployment.

Regenerate with:

```
openssl req -x509 -newkey rsa:2048 -nodes -keyout idp-key.pem -out idp-cert.pem -days 3650 -subj "/CN=navwebmcp-test-idp"
```
