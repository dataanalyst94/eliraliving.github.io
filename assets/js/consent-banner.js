/* =========================================================================
   ELIRA LIVING — Cookie consent banner (GDPR-compliant, trilingual).
   Defaults to denied; Reject is as easy as Accept; granular Preferences;
   records the choice; re-openable via any [data-consent-open] link or
   EliraConsent.open(). Wires to EliraConsent.update() in analytics.js.
   ========================================================================= */
(function () {
  "use strict";
  const LANG = window.LANG || "en";
  const Consent = window.EliraConsent;
  if (!Consent) return;

  const STR = {
    en: { title: "Your privacy", body: "We use cookies to run the shop and, with your consent, to measure traffic and show relevant ads. You can change this anytime.",
      accept: "Accept all", reject: "Reject all", prefs: "Preferences", save: "Save choices",
      necessary: "Strictly necessary", necessaryD: "Required for the cart and checkout. Always on.",
      analytics: "Analytics", analyticsD: "Helps us understand how the shop is used.",
      marketing: "Marketing", marketingD: "Lets us measure and show relevant ads (Meta, TikTok, Google).",
      privacy: "Privacy policy", settings: "Cookie settings" },
    de: { title: "Ihre Privatsphäre", body: "Wir verwenden Cookies, um den Shop zu betreiben und – mit Ihrer Einwilligung – Besuche zu messen und relevante Werbung anzuzeigen. Sie können dies jederzeit ändern.",
      accept: "Alle akzeptieren", reject: "Alle ablehnen", prefs: "Einstellungen", save: "Auswahl speichern",
      necessary: "Unbedingt erforderlich", necessaryD: "Für Warenkorb und Kasse erforderlich. Immer aktiv.",
      analytics: "Statistik", analyticsD: "Hilft uns zu verstehen, wie der Shop genutzt wird.",
      marketing: "Marketing", marketingD: "Ermöglicht Messung und relevante Werbung (Meta, TikTok, Google).",
      privacy: "Datenschutz", settings: "Cookie-Einstellungen" },
    nl: { title: "Je privacy", body: "We gebruiken cookies om de shop te laten werken en – met jouw toestemming – om bezoeken te meten en relevante advertenties te tonen. Je kunt dit altijd wijzigen.",
      accept: "Alles accepteren", reject: "Alles weigeren", prefs: "Voorkeuren", save: "Keuze opslaan",
      necessary: "Strikt noodzakelijk", necessaryD: "Nodig voor winkelwagen en afrekenen. Altijd aan.",
      analytics: "Statistieken", analyticsD: "Helpt ons begrijpen hoe de shop wordt gebruikt.",
      marketing: "Marketing", marketingD: "Maakt meting en relevante advertenties mogelijk (Meta, TikTok, Google).",
      privacy: "Privacybeleid", settings: "Cookie-instellingen" },
    fi: { title: "Yksityisyytesi", body: "Käytämme evästeitä verkkokaupan toimintaan sekä suostumuksellasi kävijäliikenteen ja ostosten mittaamiseen ja asiaankuuluvien mainosten näyttämiseen. Voit muuttaa valintaasi milloin tahansa.",
      accept: "Hyväksy kaikki", reject: "Hylkää kaikki", prefs: "Asetukset", save: "Tallenna valinnat",
      necessary: "Välttämättömät", necessaryD: "Tarvitaan ostoskoriin ja maksamiseen. Aina käytössä.",
      analytics: "Analytiikka", analyticsD: "Auttaa ymmärtämään verkkokaupan käyttöä ja mittaamaan ostoksia.",
      marketing: "Markkinointi", marketingD: "Mahdollistaa mainonnan mittaamisen ja asiaankuuluvat mainokset (Meta, TikTok, Google).",
      privacy: "Tietosuojaseloste", settings: "Evästeasetukset" },
    fr: { title: "Votre confidentialité", body: "Nous utilisons des cookies pour faire fonctionner la boutique et, avec votre consentement, mesurer le trafic et afficher des publicités pertinentes. Vous pouvez modifier votre choix à tout moment.",
      accept: "Tout accepter", reject: "Tout refuser", prefs: "Préférences", save: "Enregistrer mes choix",
      necessary: "Strictement nécessaires", necessaryD: "Nécessaires au panier et au paiement. Toujours actifs.",
      analytics: "Mesure d’audience", analyticsD: "Nous aide à comprendre l’utilisation de la boutique.",
      marketing: "Marketing", marketingD: "Permet de mesurer et d’afficher des publicités pertinentes (Meta, TikTok, Google).",
      privacy: "Politique de confidentialité", settings: "Paramètres des cookies" },
    it: { title: "La tua privacy", body: "Usiamo i cookie per far funzionare il negozio e, con il tuo consenso, misurare il traffico e mostrarti annunci pertinenti. Puoi modificare la scelta in qualsiasi momento.",
      accept: "Accetta tutti", reject: "Rifiuta tutti", prefs: "Preferenze", save: "Salva le scelte",
      necessary: "Strettamente necessari", necessaryD: "Necessari per il carrello e il pagamento. Sempre attivi.",
      analytics: "Analisi", analyticsD: "Ci aiutano a capire come viene usato il negozio.",
      marketing: "Marketing", marketingD: "Consentono di misurare e mostrare annunci pertinenti (Meta, TikTok, Google).",
      privacy: "Informativa sulla privacy", settings: "Impostazioni cookie" },
    cs: { title: "Vaše soukromí", body: "Soubory cookie používáme k fungování obchodu a s vaším souhlasem také k měření návštěvnosti a zobrazování relevantní reklamy. Volbu můžete kdykoli změnit.",
      accept: "Přijmout vše", reject: "Odmítnout vše", prefs: "Nastavení", save: "Uložit volbu",
      necessary: "Nezbytné", necessaryD: "Nutné pro košík a dokončení objednávky. Jsou vždy aktivní.",
      analytics: "Analytické", analyticsD: "Pomáhají nám porozumět tomu, jak se obchod používá.",
      marketing: "Marketingové", marketingD: "Umožňují měřit a zobrazovat relevantní reklamu (Meta, TikTok, Google).",
      privacy: "Zásady ochrany osobních údajů", settings: "Nastavení cookies" }
  };
  const S = STR[LANG] || STR.en;
  const privacyHref = "/" + LANG + "/privacy.html";

  let el;
  function build() {
    el = document.createElement("div");
    el.className = "cc";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", S.title);
    el.innerHTML = `
      <div class="cc-card">
        <h2 class="cc-title font-display">${S.title}</h2>
        <p class="cc-body">${S.body} <a href="${privacyHref}" class="link-underline">${S.privacy}</a>.</p>
        <div class="cc-prefs" data-cc-prefs hidden>
          <label class="cc-opt"><input type="checkbox" checked disabled><span><strong>${S.necessary}</strong> — ${S.necessaryD}</span></label>
          <label class="cc-opt"><input type="checkbox" data-c="analytics"><span><strong>${S.analytics}</strong> — ${S.analyticsD}</span></label>
          <label class="cc-opt"><input type="checkbox" data-c="ads"><span><strong>${S.marketing}</strong> — ${S.marketingD}</span></label>
        </div>
        <div class="cc-actions">
          <button class="btn btn-outline" data-cc="reject">${S.reject}</button>
          <button class="btn btn-outline" data-cc="prefs">${S.prefs}</button>
          <button class="btn btn-primary" data-cc="accept">${S.accept}</button>
          <button class="btn btn-primary" data-cc="save" hidden>${S.save}</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    el.querySelector('[data-cc="accept"]').addEventListener("click", () => choose({ analytics: true, ads: true }));
    el.querySelector('[data-cc="reject"]').addEventListener("click", () => choose({ analytics: false, ads: false }));
    el.querySelector('[data-cc="prefs"]').addEventListener("click", () => {
      el.querySelector("[data-cc-prefs]").hidden = false;
      el.querySelector('[data-cc="save"]').hidden = false;
      el.querySelector('[data-cc="prefs"]').hidden = true;
    });
    el.querySelector('[data-cc="save"]').addEventListener("click", () => {
      choose({ analytics: el.querySelector('[data-c="analytics"]').checked, ads: el.querySelector('[data-c="ads"]').checked });
    });
  }
  function choose(state) { Consent.update(state, true); hide(); }
  function show() {
    if (!el) build();
    const s = Consent.saved();
    if (s) { el.querySelector('[data-c="analytics"]').checked = !!s.analytics; el.querySelector('[data-c="ads"]').checked = !!s.ads; }
    el.classList.add("show");
    requestAnimationFrame(() => el.querySelector(".cc-card").focus && el.querySelector(".cc-card").setAttribute("tabindex", "-1"));
  }
  function hide() { if (el) el.classList.remove("show"); }

  Consent.open = show;

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-consent-open]").forEach(a => { a.textContent = S.settings; a.addEventListener("click", e => { e.preventDefault(); show(); }); });
    if (!Consent.saved()) show();
  });
})();
