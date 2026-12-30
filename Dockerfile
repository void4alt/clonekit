FROM mcr.microsoft.com/playwright:v1.55.0-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

ENV HOST=0.0.0.0
ENV PORT=4173
ENV CLONE_DATA_DIR=/app/data

EXPOSE 4173

CMD ["node", "src/server.mjs"]
