// Nominal CCT design targets implemented as RGB in the realtime and Blender rigs.
const warm = 0xffdbc1;
const natural = 0xffe8d4;
const clear = 0xfff1df;

// [name, colour, intensity, width, height, source [x,y,z], target [x,y,z]]
export const walnutLights = [
  ['Elevator ceiling bounce', natural, 4.0, 1.6, 0.8, [8.30, 2.77, 15.05], [8.30, 0.10, 14.9]],
  ['Entry ceiling wash', warm, 3.8, 1.25, 1.30, [8.31, 2.77, 12.12], [7.45, 0.70, 11.85]],
  ['Corridor low-glare strip', natural, 3.7, 6.9, 0.19, [4.2, 2.77, 8.15], [4.2, 0.05, 8.15]],
  ['Corridor east strip', natural, 3.7, 6.9, 0.19, [14.32, 2.77, 8.15], [14.32, 0.05, 8.15]],
  ['Living curtain wash', natural, 4.6, 4.9, 0.23, [9.12, 2.69, 0.88], [9.12, 1.19, 0.38]],
  ['Walnut slat grazing light', natural, 5.5, 3.9, 0.10, [6.75, 2.69, 2.75], [6.32, 1.37, 2.75]],
  ['Common room linear bounce', natural, 3.55, 7.2, 0.20, [11.8, 2.82, 4.32], [11.8, 0.5, 3.75]],
  ['Dining table pendants', warm, 4.6, 1.45, 0.42, [14.96, 2.02, 2.36], [14.96, 0.76, 2.36]],
  ['Dining curtain wash', natural, 4.05, 5.15, 0.23, [15.12, 2.68, 0.86], [15.12, 1.18, 0.38]],
  ['Dining return curtain wash', natural, 4.2, 1.55, 0.31, [17.64, 2.63, 2.24], [18.14, 1.18, 2.24]],
  ['Kitchen counter task', clear, 5.1, 2.46, 0.29, [17.38, 2.58, 5.64], [18.05, 0.91, 5.64]],
  ['Kitchen island task', natural, 4.2, 1.55, 0.55, [15.92, 2.02, 5.49], [15.92, 0.90, 5.49]],
  ['Primary soft ceiling', warm, 3.9, 2.3, 0.63, [3.0, 2.74, 2.15], [2.52, 0.55, 1.72]],
  ['Primary low bed light', warm, 2.6, 1.86, 0.13, [2.60, 1.44, 0.90], [2.60, 0.64, 2.72]],
  ['Guest A warm reading', warm, 4.4, 1.48, 0.62, [1.55, 2.7, 11.26], [0.98, 0.60, 11.92]],
  ['Guest B warm reading', warm, 4.4, 1.52, 0.62, [5.18, 2.7, 11.29], [4.47, 0.55, 11.96]],
  ['Ensuite mirror face light', clear, 5.1, 1.48, 0.43, [1.95, 2.20, 6.65], [1.95, 1.06, 5.92]],
  ['Ensuite ceiling fill', natural, 3.9, 1.33, 0.64, [1.90, 2.75, 5.65], [1.90, 0.02, 5.76]],
  ['Guest bath face and floor', clear, 5.1, 1.18, 0.68, [10.74, 2.72, 11.36], [11.10, 0.37, 11.32]],
  ['Gym even ceiling panel', clear, 5.3, 1.63, 0.82, [13.22, 2.72, 11.40], [13.22, 0.00, 11.4]],
  ['Study diffuse desk light', clear, 5.4, 3.1, 0.58, [17.08, 2.60, 11.26], [17.82, 0.74, 11.26]],
  ['Study warm ambient', natural, 3.5, 1.8, 0.82, [16.19, 2.76, 11.09], [16.04, 0.30, 11.18]],
];
