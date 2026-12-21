# ENGLISH FIGHTER — Multiplayer WebSocket Server
FROM node:20-alpine

WORKDIR /app

# Install production dependencies
COPY server/package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy server source and shared question bank (stays strictly on server RAM)
COPY server/src ./src
COPY js/questions ./questions

ENV NODE_ENV=production
ENV PORT=3001
ENV QUESTIONS_DIR=/app/questions

EXPOSE 3001

CMD ["node", "src/index.js"]
