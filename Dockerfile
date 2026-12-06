# Rezeptkasten: ein Container, ein Port, JSON-Persistenz im Volume /app/data.
# Reines Node (node:http), keine Abhängigkeiten, kein Build-Schritt.
FROM node:22-alpine

WORKDIR /app

# App-Code und Erststart-Daten (seed/). Was nicht ins Image gehört,
# regelt .dockerignore.
COPY . .

# Der data-Ordner kommt zur Laufzeit als Volume und muss auf der NAS
# uid 1000 (= User node) gehören.
RUN mkdir -p /app/data && chown -R node:node /app

EXPOSE 8095
ENV PORT=8095 NODE_ENV=production DATA_DIR=/app/data
USER node

CMD ["node", "server/server.mjs"]
