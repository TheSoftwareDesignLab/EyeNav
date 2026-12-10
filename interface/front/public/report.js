// EyeNav's look on Kraken's HTML report, as the panel serves it (report.css
// does the rest). It names the report in the panel's language, and gives
// Kraken's passed/failed charts EyeNav's colors: they are drawn on a canvas,
// which no stylesheet reaches. As a module it runs once the page is parsed,
// before the charts are drawn (on jQuery's ready).
import { STRINGS, chooseLanguage } from './strings.js';

const language = chooseLanguage();
const subtitle = STRINGS[language]['report.subtitle'];
for (const node of document.querySelectorAll('.eyenav-subtitle')) {
    node.textContent = subtitle;
    node.lang = language;   // The rest of the report is in Kraken's English.
}
document.title = `${subtitle} · EyeNav`;

const palette = getComputedStyle(document.documentElement);
const KRAKEN_COLORS = {
    '#26b99a': palette.getPropertyValue('--teal').trim(),   // passed
    '#e74c3c': palette.getPropertyValue('--error').trim(),  // failed
};

if (window.Chart) {
    window.Chart = new Proxy(window.Chart, {
        construct(Chart, [context, config]) {
            for (const dataset of config?.data?.datasets ?? []) {
                if (Array.isArray(dataset.backgroundColor)) {
                    dataset.backgroundColor = dataset.backgroundColor.map(color => KRAKEN_COLORS[String(color).toLowerCase()] || color);
                }
            }
            return new Chart(context, config);
        },
    });
}
