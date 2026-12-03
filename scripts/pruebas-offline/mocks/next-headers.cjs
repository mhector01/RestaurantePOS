const h = { get: () => null };
module.exports = { headers: async () => h, cookies: async () => ({ get: () => undefined, set() {}, delete() {} }) };
