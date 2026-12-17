settings.outformat="prc";
settings.render=0;
import three;
// A flat surface and a line written as tessellations rather than exact geometry.
draw(surface((0,0,0)--(2,0,0)--(2,1,0)--(0,1,0)--cycle),red,render(tessellate=true));
draw((0,0,0)--(1,1,1),blue+linewidth(0),render(tessellate=true));
