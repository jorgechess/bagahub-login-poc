// O que a página ganha com JavaScript. Sem ele, tudo funciona igual, menos "Mostrar" (o botão nem aparece).
for (const b of document.querySelectorAll("button[data-mostrar]")) {
  const campo = document.getElementById(b.dataset.mostrar);
  const nome = b.getAttribute("aria-label").replace(/^\S+ /, "");
  b.hidden = false;
  b.addEventListener("click", () => {
    const ver = campo.type === "password";
    campo.type = ver ? "text" : "password";
    b.textContent = ver ? "Ocultar" : "Mostrar";
    b.setAttribute("aria-label", `${b.textContent} ${nome}`);
  });
  // Volta a esconder antes de enviar: o navegador não guarda como texto comum o que é senha.
  campo.form?.addEventListener("submit", () => void (campo.type = "password"));
}
