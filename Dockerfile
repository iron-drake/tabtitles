FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
# The public address, for search engines and link previews, if it is another one
ARG SITE_URL=https://tabtitles.com
RUN SITE_URL=$SITE_URL npm run build

FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server server
COPY shared shared
COPY --from=build /app/dist dist
USER node
EXPOSE 3000
# Not "npm start", which would not pass on the signal to shut down.
CMD ["node", "server/index.ts"]
