FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
FROM supabase/gotrue:v2.199.0@sha256:85c8323c05854ba911a8b2968c513e7e1b4cf7ebf75a30124ae923e7127cf01f AS auth
FROM postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=auth /usr/local/bin/auth /usr/local/bin/fixture-auth
COPY --from=auth /usr/local/etc/auth/migrations /opt/fixture-auth/migrations
USER postgres
WORKDIR /app
ENTRYPOINT ["/usr/local/bin/node","/app/scripts/bdp/first-reviewer-provider-receipt-smoke.mjs"]
CMD ["--disposable-only","--native","/usr/local/bin/fixture-auth","/opt/fixture-auth/migrations"]
