settings.outformat="prc";
settings.render=0;
import three;
// Thick lines, which Asymptote draws as tubes 10bp across: a straight one as a cylinder, a curved one as patches.
unitsize(1cm);
currentprojection=orthographic(1,1,1);
path3 a=(0,0,0)--(4,0,0);
path3 b=(0,2,0)..(2,4,0)..(4,2,0);
draw(a,linewidth(10)+red);
draw(b,linewidth(10)+blue);
a=scale3(28.346456692913386)*a;
b=scale3(28.346456692913386)*b;
for(int i=0; i < length(a); ++i) write("TRUTH a "+format("%.17g",point(a,i).x)+" "+format("%.17g",point(a,i).y)+" "+format("%.17g",point(a,i).z)+" "+format("%.17g",postcontrol(a,i).x)+" "+format("%.17g",postcontrol(a,i).y)+" "+format("%.17g",postcontrol(a,i).z)+" "+format("%.17g",precontrol(a,i+1).x)+" "+format("%.17g",precontrol(a,i+1).y)+" "+format("%.17g",precontrol(a,i+1).z)+" "+format("%.17g",point(a,i+1).x)+" "+format("%.17g",point(a,i+1).y)+" "+format("%.17g",point(a,i+1).z));
for(int i=0; i < length(b); ++i) write("TRUTH b "+format("%.17g",point(b,i).x)+" "+format("%.17g",point(b,i).y)+" "+format("%.17g",point(b,i).z)+" "+format("%.17g",postcontrol(b,i).x)+" "+format("%.17g",postcontrol(b,i).y)+" "+format("%.17g",postcontrol(b,i).z)+" "+format("%.17g",precontrol(b,i+1).x)+" "+format("%.17g",precontrol(b,i+1).y)+" "+format("%.17g",precontrol(b,i+1).z)+" "+format("%.17g",point(b,i+1).x)+" "+format("%.17g",point(b,i+1).y)+" "+format("%.17g",point(b,i+1).z));
