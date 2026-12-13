/** One JSON line per event on stdout (most hosts collect stdout). Never logs tokens. */
const line = (level, a, b) => {
  const [data, msg] = typeof a === 'string' ? [{}, a] : [a ?? {}, b];
  console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...data }));
};
export const log = {
  info: (a, b) => line('info', a, b),
  warn: (a, b) => line('warn', a, b),
  error: (a, b) => line('error', a, b),
};
