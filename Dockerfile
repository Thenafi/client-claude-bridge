FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
USER node
EXPOSE 8080
# Apply any new migrations, then serve. Client scripts can be run here with `fly ssh console`.
CMD ["sh", "-c", "node --import tsx scripts/migrate.ts && exec node --import tsx src/main.ts"]
