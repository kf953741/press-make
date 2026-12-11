// First-party Voxa3D articulated cyber kart + 52-bone animated racing driver.
// Native Voxa3D 52-bone topology recognition resolves `bone_0` -> hips automatically.
export const heroAppearance = {
  caption: "Voxa3D 赛博卡丁车 · 三圈霓虹竞速",
  options: {
    bodyUrl: "./assets/models/voxa_kart.glb",
    driverUrl: "./assets/models/voxa_driver.glb",
    animatedDriver: {
      seatedHeightMeters: 1.46,
      clipName: "drive",
      yawRadians: Math.PI,
      seatOffset: [0, 0.165, 0] as const,
    },
  },
};
