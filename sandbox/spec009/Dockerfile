# Dedicated research image; Code Mode remains disabled pending security review.
FROM node:24-alpine@sha256:f20c179292581ef2924be1cd1ccbde34a37d485fe5fa4abeca0cb703c3b20b53
ENV NODE_ENV=production
USER 65534:65534
WORKDIR /tmp
ENTRYPOINT ["node", "--permission", "--input-type=module"]
