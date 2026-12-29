# Compiles the service. compose.yaml also provisions with this stage, since it
# has the dev dependencies.
FROM node:24-slim AS build
WORKDIR /app
# `npm install` writes package-lock.json, so run that first
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Runs it, with only its production dependencies
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
USER node
# Not `npm start`, which doesn't pass on the signal to stop
CMD ["node", "dist/index.js"]
