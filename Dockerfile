FROM node:22.12.0-alpine3.21

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .

# data (produkty, fotky, objednávky, session) jsou v MariaDB; adresář data/ slouží jen k úvodnímu naplnění
RUN mkdir -p /app/public/uploads /app/data \
    && chown -R node:node /app/public/uploads /app/data

USER node

EXPOSE 8080

CMD ["node", "server.js"]
