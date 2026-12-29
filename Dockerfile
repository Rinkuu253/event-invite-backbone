FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/dashboard/package.json apps/dashboard/
COPY packages/core/package.json packages/core/
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production DASHBOARD_DIR=./dashboard
COPY --from=build /app/apps/api/dist ./dist
COPY --from=build /app/apps/api/migrations ./migrations
COPY --from=build /app/apps/dashboard/dist ./dashboard
RUN echo '{"type":"module"}' > package.json
USER node
EXPOSE 4000
CMD ["sh", "-c", "node dist/migrate.js && exec node dist/server.js"]
