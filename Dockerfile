# One image for the gateway and the owner commands.
# ponytail: it carries the build tools too. Split the build into its own stage when image size matters.
FROM node:26.13.1-slim
# workerd needs the system's certificates to call pawaPay.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /momo
RUN npm install --global pnpm@12.21.0
COPY . .
RUN pnpm install --frozen-lockfile \
  && node apps/gateway/build.ts \
  && cp apps/gateway/momo.capnp apps/gateway/dist/ \
  && ln -s "$(node -p "require('workerd').default")" /usr/local/bin/workerd \
  && mkdir /data && chown node:node /data
USER node
CMD ["workerd", "serve", "apps/gateway/dist/momo.capnp"]
