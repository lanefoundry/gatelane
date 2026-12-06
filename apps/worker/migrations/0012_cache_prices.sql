-- Separate prompt-cache prices for custom model prices (USD per 1M tokens).
-- NULL: cached tokens are charged at the input price.
ALTER TABLE model_prices ADD COLUMN cache_read_per_million REAL;
ALTER TABLE model_prices ADD COLUMN cache_write_per_million REAL;
