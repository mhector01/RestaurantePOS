// Solo contexto HTTP simulado; las acciones y transacciones usan la BD real de prueba.
module.exports = {
  requireAdmin: async () => ({ id: -1, name: "Prueba eventos", role: "OWNER" }),
  revalidatePath: () => {},
};
