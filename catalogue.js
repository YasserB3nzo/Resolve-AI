"use strict";

// Prices from Data and Docs.pdf, in USD cents. The demo uses a fixed 10 DH per USD.
const demoRate = 10;
const catalogue = [
  { id: "P-01", spokenName: "wireless headphones", name: "Casque sans fil", category: "tech", usdCents: 5999 },
  { id: "P-02", spokenName: "running shoes", name: "Chaussures de course", category: "sport", usdCents: 7999 },
  { id: "P-03", spokenName: "ceramic coffee mug set", name: "Lot de tasses en céramique", category: "home", usdCents: 2499 },
  { id: "P-04", spokenName: "laptop backpack", name: "Sac à dos pour ordinateur", category: "accessories", usdCents: 4499 },
  { id: "P-05", spokenName: "desk lamp", name: "Lampe de bureau", category: "home", usdCents: 2999 },
  { id: "P-06", spokenName: "USB-C cable", name: "Câble USB-C", category: "tech", usdCents: 999 },
  { id: "P-07", spokenName: "yoga mat", name: "Tapis de yoga", category: "sport", usdCents: 1999 },
  { id: "P-08", spokenName: "water bottle", name: "Gourde", category: "sport", usdCents: 1499 },
  { id: "P-09", spokenName: "Bluetooth speaker", name: "Enceinte Bluetooth", category: "tech", usdCents: 3999 },
  { id: "P-10", spokenName: "mechanical keyboard", name: "Clavier mécanique", category: "tech", usdCents: 6999 },
  { id: "P-11", spokenName: "cotton throw blanket", name: "Plaid en coton", category: "home", usdCents: 3499 },
  { id: "P-12", spokenName: "phone case", name: "Coque de téléphone", category: "accessories", usdCents: 1299 },
];
const products = catalogue.map(({ id, name, spokenName, category, usdCents }) => ({
  id,
  name,
  spokenName,
  category,
  centimes: usdCents * demoRate,
  image: `assets/produits/${id.toLowerCase()}.webp`,
}));

if (typeof module !== "undefined") module.exports = products;
