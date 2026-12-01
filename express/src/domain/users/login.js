export function makeLogin({ userRepository, verifyPassword, issueToken }) {
  return async function login({ email, password }) {
    const user = await userRepository.findCredentialsByEmail(email.toLowerCase());
    const matches = await verifyPassword(password, user?.passwordHash);
    // Correo desconocido, contraseña incorrecta y cuenta inactiva comparten el mismo error.
    if (!matches || user?.status !== 'active') return null;
    return issueToken(user.id);
  };
}
