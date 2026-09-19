// Официальная схема husky 9 для prod/CI: `pnpm install --prod` в Docker не
// ставит devDependencies, и голый `"prepare": "husky"` ронял сборку образа
// («sh: husky: not found»). Хуки нужны только в рабочей копии разработчика.
if (process.env.NODE_ENV === 'production' || process.env.CI === 'true') {
  process.exit(0);
}
const husky = (await import('husky')).default;
console.log(husky());
