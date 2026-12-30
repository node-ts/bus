# Compiles every service. compose.yaml also provisions with this stage, since it
# has the dev dependencies.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY messages/package.json messages/
COPY sales/package.json sales/
COPY billing/package.json billing/
COPY shipping/package.json shipping/
# Installs the versions in package-lock.json, if there is one. Commit yours, and
# change this to `npm ci`, which fails without it.
RUN npm install
COPY . .
RUN npx tsc --build sales billing shipping

# Runs one of them, with only its production dependencies
FROM node:24-slim
ARG SERVICE
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/messages/package.json messages/
COPY --from=build /app/${SERVICE}/package.json ${SERVICE}/
RUN npm ci --workspace ${SERVICE}
COPY --from=build /app/messages/dist messages/dist
COPY --from=build /app/${SERVICE}/dist ${SERVICE}/dist
WORKDIR /app/${SERVICE}
USER node
# Not `npm start`, which doesn't pass on the signal to stop
CMD ["node", "dist/index.js"]
