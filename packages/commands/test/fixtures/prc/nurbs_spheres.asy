settings.outformat="prc";
settings.render=0;
import three;
// The same spheres written as rational NURBS patches (Asymptote's default).
draw(unitsphere,red,render(compression=0));
draw(shift(3,0,0)*scale3(0.5)*unitsphere,green,render(compression=0));
