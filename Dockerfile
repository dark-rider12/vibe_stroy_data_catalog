FROM python:3.11-slim

# Install Node.js and npm for building frontend assets and running the web server
RUN apt-get update && apt-get install -y \
    curl \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy dependency specifications
COPY requirements.txt package.json package-lock.json ./

# Install Python and Node dependencies
RUN pip install --no-cache-dir -r requirements.txt
RUN npm install

# Copy application source code
COPY . .

# Expose HTTP port for the web server
EXPOSE 3000

# Default command: generate catalog and start server
CMD ["sh", "-c", "python generate_catalog.py && node server.js"]
