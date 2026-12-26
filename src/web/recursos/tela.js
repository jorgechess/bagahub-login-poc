// O que a página ganha com JavaScript. Sem ele, tudo funciona igual, menos "Mostrar" e "Copiar" (os botões nem aparecem).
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
for (const b of document.querySelectorAll("button[data-copiar]")) {
  if (!navigator.clipboard) break; // sem permissão para copiar (página sem https): fica o texto para selecionar
  const nome = b.textContent;
  b.hidden = false;
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById(b.dataset.copiar).textContent.replace(/\s/g, ""));
      b.textContent = "Copiada";
    } catch {
      b.textContent = "Segure o texto para copiar";
    }
    setTimeout(() => (b.textContent = nome), 2000);
  });
}
