# Laser AR

Prototype web de laser game en réalité augmentée, à jouer entre amis avec son téléphone, dehors comme dedans.

## Comment jouer

1. Chaque joueur porte un vêtement d'une **couleur vive unique** (t-shirt, chasuble de sport, dossard) : rouge, jaune, vert, cyan, bleu ou violet.
2. Ouvre le site sur ton téléphone, entre ton pseudo et choisis ta couleur.
3. Un joueur crée la partie et donne le **code à 4 lettres** ; les autres le rejoignent.
4. L'hôte choisit le mode (chacun pour soi ou équipes) et lance la partie.
5. Vise une personne avec le viseur (il devient rouge quand une personne est détectée) et appuie sur **FEU**.

Le mode **Entraînement** permet de tester la caméra, la détection et la reconnaissance de couleur sans réseau.

## Comment ça marche

- **Détection** : l'IA MediaPipe (modèle EfficientDet Lite0) détecte les personnes dans l'image de la caméra, directement sur le téléphone.
- **Identification** : au tir, le jeu regarde la couleur dominante du buste de la personne visée pour savoir quel joueur est touché.
- **Réseau** : les téléphones s'échangent de petits messages via un serveur MQTT public (HiveMQ, EMQX en secours). Il faut Internet (Wi-Fi ou 4G/5G), mais aucun serveur à nous.
- **Règles** : 100 PV, 20 dégâts par tir, chargeur de 8, rechargement 1,8 s. Réglables en haut de `app.js` (`CFG`).

## Limites connues

- Les couleurs ternes, le noir, le blanc, le gris et les tons de peau ne sont pas reconnus. Il faut des couleurs saturées.
- Deux joueurs ne doivent pas porter la même couleur.
- Lumière faible ou contre-jour : moins fiable.
- Le serveur MQTT est public : n'importe qui connaissant le code pourrait écouter la partie. Sans importance pour un jeu entre amis.
- Pas de protection contre la triche.

## Fichiers

- `index.html` : écrans (accueil, salle, jeu)
- `style.css` : apparence
- `app.js` : toute la logique (caméra, IA, tir, réseau, règles)
