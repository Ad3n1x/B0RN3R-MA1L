FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --include=dev: build tools (vite/tsc) must install even if NODE_ENV=production is set by the host
RUN npm ci --include=dev
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY package.json ./
EXPOSE 4000
CMD ["node", "dist-server/server/index.js"]
