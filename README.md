# Base_de_Datos-Proyecto_Administracion de prision
Proyecto realizado para la materia base de datos

Empezaremo un proyecto

**Equipo Rojo**
>Lider de equipo

Ochoa Castillejo Absalón/ Exxa27 

>Integrantes

Arellano Guerrero Andrea Guadalupe/ Andrearellan1

Gonzalez Gonzalez Octavio/ Octavio

Reyes Nacarro Leonardo Israel/

Villaseñor Ortega Luis Alberto/ luisvillasenor3768-design

---

## Inicio de sesión (sprint 3)

El frontend de consultas (`sprint3_ysa/app`) ya exige sesión: las credenciales se validan contra la
tabla `usuario` de PostgreSQL (contraseñas bcrypt) y los endpoints `/api/*` quedan protegidos.

- Documentación completa, endpoints y credenciales de prueba: **[sprint3_ysa/LOGIN.md](sprint3_ysa/LOGIN.md)**
- Arranque rápido:

  ```powershell
  cd sprint3_ysa
  .\run.ps1 -Paso postgres      # esquema + datos + usuarios de la app
  cd app
  npm install
  npm start                     # http://localhost:3000
  ```

- Usuarios de la app: `admin / admin123`, `guardia / guardia123`, `consulta / consulta123`.
