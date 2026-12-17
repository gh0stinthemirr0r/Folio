settings.outformat="prc";
settings.render=0;
import three;
// A cylinder and a disc, placed by coordinate systems.
draw(shift(0,3,0)*unitcylinder,blue);
draw(shift(-3,0,0)*unitdisk,magenta);
