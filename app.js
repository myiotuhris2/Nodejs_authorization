const path = require('path');

const express = require('express');
const bodyParser = require('body-parser');
const session=require('express-session')
const mongoose=require('mongoose')
const MongoDBStore=require('connect-mongodb-session')(session)//a function which should execute to which you pass session
const errorController = require('./controllers/error');
const csrf=require('csurf')
const flash=require('connect-flash')

const app = express();
//const mongoConnect=require('./util/database').mongoConnect

const store=new MongoDBStore({
    uri:'mongodb+srv://sarkartrisha200_db_user:iSDaFHcqvBktUSpw@cluster0.dlu2ota.mongodb.net/shop',
    collection:'sessions'
})
app.set('view engine', 'ejs');
app.set('views', 'views');

const adminRoutes = require('./routes/admin');
const shopRoutes = require('./routes/shop');
const authRoutes=require('./routes/auth')
const User=require('./models/user')

app.use(bodyParser.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({secret:'my secret',resave:false,saveUninitialized:false,store:store}))//long string for signing the hash which secretly stores our id in the cookie
//session will not be saved on every request that is done, on every response that is sent but only if something changes in the session
//improves performance
//no session gets saved for a request where it does not need to be saved
//cookie can also be configured cookie:{}

const csrfProtection=csrf()
app.use(csrfProtection)
app.use(flash())
// app.use((req,res,next)=>{//this middleware execs on every incoming reqs before our route handles it
//     //so data is stored in same request cycle in our route handlers controllers
//     User.findById("6a2fa43184a464fc29f0a219").then(user=>{
//         req.user=user;//mongoose model with all methods available
//         next();
//     }).catch(err=>console.log(err))
// })


app.use((req,res,next)=>{
    if(!req.session.user)
        return next()
    User.findById(req.session.user._id).then(user=>{
        req.user=user;
        next();
    }).catch(err=>console.log(err))
})

app.use((req,res,next)=>{
    res.locals.isAuthenticated=req.session.isLoggedIn
    res.locals.csrfToken=req.csrfToken()
    next()
})


app.use('/admin', adminRoutes);
app.use(shopRoutes);
app.use(authRoutes)

app.use(errorController.get404);
mongoose.connect('mongodb+srv://sarkartrisha200_db_user:iSDaFHcqvBktUSpw@cluster0.dlu2ota.mongodb.net/shop?appName=Cluster0')
.then(result=>{
    console.log('Connected')
    // User.findOne().then(user=>{
    //     if(!user){
    //     const user=new User({
    //     name:'Max',
    //     email:'max@test.com',
    //     cart:[]
    // })
    // user.save()
    // }
    // })
    app.listen(3000);
})
.catch(error=>
    console.log(error)
)

    
