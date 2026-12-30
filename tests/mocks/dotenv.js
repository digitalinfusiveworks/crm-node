// Jest stand-in for dotenv (jest.config.js › moduleNameMapper): tests never read a developer's .env.
// See tests/setup/noDotenv.js for the reason.
module.exports = { config: () => ({ parsed: {} }), parse: () => ({}) };
