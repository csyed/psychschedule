# Minimal Node.js image — node:sqlite requires Node 22.5+
FROM node:22-slim

WORKDIR /app

# Install dependencies first (better Docker layer caching)
COPY package*.json ./
RUN npm install --omit=dev

# Copy the rest of the app
COPY . .

# The app reads PORT from the environment (fly.io sets this automatically)
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
