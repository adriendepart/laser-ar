# Laser AR

Prototype web de laser game en réalité augmentée, à jouer entre amis avec son téléphone, dehors comme dedans.

## Comment jouer

1. Ouvre le site sur ton téléphone et entre ton pseudo.
2. Un joueur crée la partie et donne le **code à 4 lettres** ; les autres le rejoignent.
3. Dans la salle, chaque joueur se fait prendre en **photo de face et de dos** (en entier) par un ami, avec son propre téléphone.
4. L'hôte choisit le mode (chacun pour soi ou équipes) et lance la partie.
5. Vise une personne avec le viseur (il devient rouge quand une personne est détectée) et appuie sur **FEU**.

Le mode **Entraînement** permet de tester la reconnaissance sans réseau : vise un ami, touche « Mémoriser » (face, puis dos), puis tire. Le jeu affiche qui il reconnaît et les scores de ressemblance.

## Gameplay

- **Équipement** : 6 armes principales (fusil d'assaut, mitraillette, fusil à pompe, fusil tactique à lunette, fusil de précision, mitrailleuse légère) et 2 secondaires (pistolet, revolver). Stats différentes : dégâts, cadence, portée, précision, maniabilité. Tout est dans `weapons.js`.
- **Armes en 3D** (three.js) en vue subjective, avec reflets métal, recul, flash de bouche, animation de rechargement et de changement d'arme.
- **VISER** : la caméra zoome, la dispersion diminue, viseur point rouge. Les fusils à lunette affichent une vraie lunette avec un fort grossissement.
- **Tir** automatique (doigt maintenu), semi-auto, à verrou ou à pompe. Dispersion plus forte au tir à la hanche et en rafale.
- **Tir à la tête** (haut de la silhouette) : dégâts multipliés, surtout au fusil de précision.
- **Distance** estimée à partir de la taille de la silhouette : au-delà de la portée de l'arme, les dégâts baissent.
- **Chargeur + réserve**, rechargement tactique plus rapide s'il reste des balles.
- **Vie qui se régénère** après 4 s sans être touché.
- **Modes** : Mêlée générale (1er à 10 éliminations, réapparition), Match à mort par équipe (1re équipe à 20), Élimination (une seule vie).
- Fil des éliminations, marqueurs de touche et d'élimination, séries.

## Comment ça marche

- **Détection** : l'IA MediaPipe (modèle EfficientDet Lite0) détecte les personnes dans l'image de la caméra, directement sur le téléphone.
- **Identification** : les photos de face et de dos donnent une « signature » de chaque joueur : répartition des couleurs du haut et du bas de la tenue, plus une empreinte d'image calculée par une IA (MobileNet). Au tir, la personne visée est comparée à toutes les signatures ; le joueur le plus ressemblant est touché, si la ressemblance est assez forte et nette.
- **Réseau** : les téléphones s'échangent de petits messages via un serveur MQTT public (HiveMQ, EMQX en secours). Il faut Internet (Wi-Fi ou 4G/5G), mais aucun serveur à nous.
- **Règles** : 100 PV, 20 dégâts par tir, chargeur de 8, rechargement 1,8 s. Réglables en haut de `app.js` (`CFG`).

## Limites connues

- Deux joueurs habillés presque pareil (ex. tout en noir) seront confondus : le jeu préfère alors ne rien toucher.
- Il faut garder la même tenue que sur les photos (pas de veste enlevée en cours de partie).
- Les seuils de reconnaissance (`minScore`, `minMargin` dans `CFG`) sont à ajuster après les premiers tests.
- Lumière faible ou contre-jour : moins fiable.
- Le serveur MQTT est public : n'importe qui connaissant le code pourrait écouter la partie. Sans importance pour un jeu entre amis.
- Pas de protection contre la triche.

## Fichiers

- `index.html` : écrans (accueil, salle, jeu)
- `style.css` : apparence
- `app.js` : toute la logique (caméra, IA, tir, réseau, règles)

## Crédits

Modèles 3D d'armes : pack « Ultimate Guns » de [Quaternius](https://quaternius.com), licence CC0 (domaine public), via [shooter-asset-library](https://github.com/Touhid-HZ/shooter-asset-library). Fichiers dans `models/`.
