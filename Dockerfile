FROM node:18-alpine

WORKDIR /app

# Copy package.json and yarn.lock
COPY package.json yarn.lock ./

# Install dependencies using yarn
RUN yarn install --frozen-lockfile --production

# Copy app source
COPY . .

# Expose port
EXPOSE 3000

# Start app
CMD ["yarn", "start"]