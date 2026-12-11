// First-party Voxa3D articulated cyber kart + 52-bone animated racing driver.
// Native Voxa3D 52-bone topology recognition resolves `bone_0` -> hips automatically.
export const heroAppearance = {
  caption: "Voxa3D 赛博卡丁车 · 一圈定胜负",
  options: {
    bodyUrl: "./assets/models/voxa_kart.glb",
    driverUrl: "./assets/models/voxa_driver.glb",
    animatedDriver: {
      seatedHeightMeters: 1.18,
      clipName: "drive",
      yawRadians: Math.PI,
      seatOffset: [0, 0.17, 0.01] as const,
    },
  },
};
