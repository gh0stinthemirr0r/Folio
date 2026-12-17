settings.outformat="prc";
settings.render=0;
import three;
// Spheres written as PRC spheres.
draw(unitsphere,red,render(sphere=PRCsphere));
draw(shift(3,0,0)*scale3(0.5)*unitsphere,green,render(sphere=PRCsphere));
